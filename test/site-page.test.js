'use strict';
/** What the chat's page decides by itself, in the visitor's browser. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { turnsToSend, leftText, askOn } = require('../src/site/page/chat.js');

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
  assert.doesNotMatch(fs.readFileSync(path.join(PAGE, 'chat.html'), 'utf8'), /\son\w+=|\sstyle=|<style|<script(?! src="chat\.js")/, 'its own rules would not let that run');
});
