'use strict';
// Every contract mode is sold in the test file that requires this, as in a build with the prepaid modes switched back on.
// By default only `pass` is sold (src/contract-modes.js): the files that buy or sell a metered contract require this, and
// test/contract-modes.test.js checks what the default refuses.
process.env.J41_CONTRACT_MODES = 'per_request,metered_term,pass';
