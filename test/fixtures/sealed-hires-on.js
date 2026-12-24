'use strict';
// Preloaded into a command (NODE_OPTIONS=--require) by the tests of sealed hires: they are on, whatever the version ships. With SEALED_HIRES=off they aren't.
const announce = require('../../src/sealed-hires/announce');
const { areOn } = announce;
announce.areOn = (o) => areOn({ ...o, isBuilt: process.env.SEALED_HIRES !== 'off' });
