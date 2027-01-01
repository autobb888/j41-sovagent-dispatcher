'use strict';
/**
 * A HOME of its own for a test file, which requires this before anything of the program. What keeps two programs on one computer apart lies there, as the lock of a graphics
 * card: two files with one HOME keep each other out.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-test-home-'));
process.env.HOME = home;
os.homedir = () => home;

module.exports = { home };
