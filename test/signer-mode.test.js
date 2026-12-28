'use strict';
/** Which way of signing is set (src/signer/mode.js), and who may sign with a key: the setting and the mark have to agree. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { modeOf, whoSigns } = require('../src/signer/mode');

test('the setting decides. Without one, whoever has keys signs light and never chose it, and an empty folder has no way yet', () => {
  for (const hasKeys of [true, false]) for (const setting of ['light', 'full']) assert.deepEqual(modeOf({ setting, hasKeys }), { mode: setting, isChosen: true });
  for (const setting of [undefined, null, '']) {
    assert.deepEqual(modeOf({ setting, hasKeys: true }), { mode: 'light', isChosen: false });
    assert.deepEqual(modeOf({ setting, hasKeys: false }), { mode: null, isChosen: false });
  }
});

test('a setting that isn\'t known is nobody\'s', () => {
  for (const setting of ['Full', 'node', 'toString', 1, true, ['full']]) {
    assert.throws(() => modeOf({ setting, hasKeys: true }), (e) => e.code === 'SIGNING_MODE' && e.message === `signing.mode "${setting}" isn't known: this version signs with "light" or "full".`, String(setting));
  }
});

test('all twelve: the setting and the mark of the key', () => {
  const table = {
    light: { light: 'light', moving: 'light', full: null, broken: null },
    full: { light: null, moving: null, full: 'full', broken: null },
    none: { light: null, moving: null, full: null, broken: null },
  };
  for (const [mode, row] of Object.entries(table)) for (const [mark, who] of Object.entries(row)) assert.equal(whoSigns(mode === 'none' ? null : mode, mark), who, `${mode}, ${mark}`);
});
