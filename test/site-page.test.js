'use strict';
/** What the chat's page decides by itself, in the visitor's browser. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { turnsToSend, leftText, restText, packNow, readersText, askOn } = require('../src/site/page/chat.js');
const NUMBERS = require('../src/site/page/numbers.js');

const PAGE = path.join(__dirname, '..', 'src', 'site', 'page');

test('the last ten turns go along, each cut at the length of a question', () => {
  const turns = Array.from({ length: 13 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `${i} ${'x'.repeat(3000)}`, seen: true }));
  const sent = turnsToSend(turns);
  assert.deepEqual([sent.length, sent[0].content.slice(0, 2), sent[0].content.length, Object.keys(sent[0])], [10, '3 ', 2000, ['role', 'content']]);
});

test('what is left is said in words', () => {
  const at = { most: 5, backAt: '2026-12-27T00:00:00.000Z' };
  assert.equal(leftText({ ...at, left: 5 }), '5 free questions left today');
  assert.equal(leftText({ ...at, left: 1 }), '1 free question left today');
  assert.equal(leftText({ ...at, left: 0 }, () => '01:00'), 'No free questions left today. New ones come at 01:00.');
  assert.equal(leftText({ ...at, most: 0, left: 0 }), 'There are no free questions here.');
});

test('of several packs the one that ends first answers, and what is left in it is said beside the free questions', () => {
  const now = Date.parse('2026-12-26T12:00:00Z');
  const pack = (code, left, day) => ({ code, unit: 'question', left, endsAt: `2027-01-${day}T00:00:00.000Z` });
  const [late, soon] = [pack('late', 50, '25'), pack('soon', 2, '10')];
  assert.equal(packNow([late, soon], now), soon);
  assert.equal(packNow([late, { ...soon, left: 0 }], now), late);
  assert.equal(packNow([{ ...late, endsAt: '2026-12-26T11:59:59Z' }], now), null);
  const words = { timeOf: () => '01:00', dayOf: () => '10 January' };
  const free = { most: 5, left: 3, backAt: '2026-12-27T00:00:00.000Z' };
  assert.equal(restText(free, null, words), '3 free questions left today');
  assert.equal(restText(free, soon, words), '3 free questions left today, then 2 questions in your pack until 10 January');
  assert.equal(restText({ ...free, left: 0 }, { ...soon, left: 1 }, words), '1 question left in your pack, until 10 January');
});

test('who reads a question is said, with the company that carries it where there is one', () => {
  const words = 'The seller\'s program and the company of its AI model read what you write';
  assert.equal(readersText(null), `${words}. Junction41 doesn't.`);
  assert.equal(readersText('Cloudflare'), `${words}, and Cloudflare, which carries it there, can too. Junction41 doesn't.`);
  assert.ok(fs.readFileSync(path.join(PAGE, 'chat.html'), 'utf8').includes(`<span id="readers">${readersText(null)}</span>`), 'the page says it before its program runs');
});

test('a line that breaks is tried again, and an answer that isn\'t ready is waited for', async () => {
  const waited = [];
  const rest = async (ms) => { waited.push(ms); };
  const answers = (...all) => async () => { const next = all.shift(); if (next instanceof Error) throw next; return next; };
  const done = { status: 200, body: { answer: 'x' } };
  const waiting = { status: 202, body: { waiting: true } };
  assert.equal(await askOn(answers(new Error('cut'), { status: 524, body: null }, waiting, waiting, new Error('cut'), done), rest), done);
  assert.deepEqual(waited, [1000, 2000, 1000]);
  const no = { status: 429, body: { error: 'FREE_USED_UP' } };
  assert.equal(await askOn(answers(no), rest), no, 'a clear no isn\'t asked again');
  let asked = 0;
  assert.equal(await askOn(async () => { asked += 1; throw new Error('away'); }, rest), null);
  assert.equal(asked, 5);
});

test('what others wrote is put in as text, never as markup', () => {
  const code = fs.readFileSync(path.join(PAGE, 'chat.js'), 'utf8');
  assert.doesNotMatch(code, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function|srcdoc|DOMParser/);
  assert.doesNotMatch(fs.readFileSync(path.join(PAGE, 'chat.html'), 'utf8'), /\son\w+=|\sstyle=|<style|<script(?! src="(?:chat|numbers)\.js")/, 'its own rules would not let that run');
});

test('the numbers of the chat stand in one file, which the page and the server read', () => {
  const site = path.join(PAGE, '..');
  const files = [...fs.readdirSync(site), ...fs.readdirSync(PAGE).map((name) => path.join('page', name))].filter((name) => /\.\w+$/.test(name) && !name.endsWith('numbers.js'));
  assert.ok(files.length >= 8);
  const large = new Set(Object.values(NUMBERS).filter((n) => n >= 1000)); // a smaller one can be anything: a status, a share
  for (const name of files) {
    for (const [n] of fs.readFileSync(path.join(site, name), 'utf8').matchAll(/(?<![\w.#-])\d[\d_]*(?!\w)/g)) assert.ok(!large.has(Number(n.replaceAll('_', ''))), `${n} in ${name}`);
  }
  const example = fs.readFileSync(path.join(__dirname, '..', 'docs', 'config.toml.example'), 'utf8');
  assert.match(example, new RegExp(`answers_at_once = ${NUMBERS.answersAtOnce} .*\\b${NUMBERS.waiting} more questions wait`));
});
