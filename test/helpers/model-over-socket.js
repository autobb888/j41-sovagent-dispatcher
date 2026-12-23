'use strict';
/** Loaded before a worker in a container without a network (NODE_OPTIONS): what it asks its model goes to a socket in a folder of the test. */
const undici = require(require.resolve('undici', { paths: ['/app'] }));

const ask = undici.fetch;
const dispatcher = new undici.Agent({ connect: { socketPath: '/test/model.sock' } });
undici.fetch = (url, o) => ask(url, { ...o, dispatcher });
