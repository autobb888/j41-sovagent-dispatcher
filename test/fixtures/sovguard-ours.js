'use strict';
// Preloaded into a command (NODE_OPTIONS=--require) by the tests of SovGuard: the SDK names the made-up one of SOVGUARD_OURS ({ identity, signingKeys,
// address }) as the one that Junction41 runs on testnet, or none with `null`, whatever the SDK that is shipped names.
const known = require('@junction41/sovagent-sdk/dist/sealed-hire/sovguard/identity.js');
const is = JSON.parse(process.env.SOVGUARD_OURS);
known.SOVGUARD = { ...known.SOVGUARD, verustest: is };
known.SOVGUARD_IDENTITY = { ...known.SOVGUARD_IDENTITY, verustest: is?.identity ?? null };
