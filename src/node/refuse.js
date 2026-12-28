'use strict';
/** An error with a code and words for the person. `exitCode` as in the other commands. */
module.exports = (code, message, more) => Object.assign(new Error(message), { code, exitCode: 1, ...more });
