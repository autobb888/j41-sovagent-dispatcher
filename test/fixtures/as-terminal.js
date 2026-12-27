'use strict';
// Preloaded into a program (NODE_OPTIONS=--require) by the tests in which somebody sits at a terminal: what is piped in is what they type.
for (const name of ['stdin', 'stdout', 'stderr']) Object.defineProperty(process[name], 'isTTY', { value: true });
