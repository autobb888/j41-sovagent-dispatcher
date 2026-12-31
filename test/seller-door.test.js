'use strict';
/** Where a buyer finds a seller's program: where Junction41 says it apart from the website, there, and else where it always was. */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { baseOf, doorOf } = require('../src/seller-door');
const { datasetDoorOrigin, datasetQuoteUrl } = require('../src/dataset-quote');
const { livePublicUrlFields } = require('../src/model-public-url');

test('an address is taken with its path, without a slash at its end, and without the way to a model\'s calls', () => {
  for (const [said, is] of [
    ['https://a.example', 'https://a.example'], ['https://a.example/', 'https://a.example'], ['https://a.example/shop/', 'https://a.example/shop'],
    ['http://a.example:8080/x?y=1#z', 'http://a.example:8080/x'], ['https://a.example/j41/proxy/v1', 'https://a.example'],
    ['ftp://a.example', null], ['javascript:alert(1)', null], ['', null], [undefined, null], ['a.example', null],
  ]) assert.equal(baseOf(said), is, String(said));
});

test('the address that is named for programs counts before the website, and an older Junction41 names none', () => {
  assert.equal(doorOf({ door: 'https://a.example/shop/' }), 'https://a.example/shop');
  for (const listing of [{}, { door: null }, { door: 'nonsense' }, { door: 7 }, null, undefined]) assert.equal(doorOf(listing), null);
  assert.equal(datasetDoorOrigin({ door: 'https://prog.example/shop', website: 'https://people.example' }), 'https://prog.example/shop');
  assert.equal(datasetDoorOrigin({ website: 'https://people.example' }), 'https://people.example');
});

test('a question goes to the seller\'s own path', () => {
  assert.match(String(datasetQuoteUrl('https://prog.example/shop', 'iSeller')), /^https:\/\/prog\.example\/shop\/j41\/datasets\//);
});

test('a model\'s address goes to where its form has it', () => {
  assert.deepEqual(livePublicUrlFields('https://m.example', { isNewForm: true }).profileWebsite, undefined);
  assert.equal(livePublicUrlFields('https://m.example').profileWebsite, 'https://m.example');
});
