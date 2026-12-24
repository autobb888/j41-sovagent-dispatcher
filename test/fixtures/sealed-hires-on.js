'use strict';
// Preloaded into a command (NODE_OPTIONS=--require) by the tests of sealed hires, for as long as those aren't switched on in the version that is shipped.
const announce = require('../../src/sealed-hires/announce');
const { areOn } = announce;
announce.areOn = (o) => areOn({ ...o, isBuilt: true });
