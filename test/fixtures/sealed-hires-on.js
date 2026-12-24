'use strict';
// Preloaded into a command (NODE_OPTIONS=--require) by the tests of sealed hires: they are on, whatever the version ships.
const announce = require('../../src/sealed-hires/announce');
const { areOn } = announce;
announce.areOn = (o) => areOn({ ...o, isBuilt: true });
