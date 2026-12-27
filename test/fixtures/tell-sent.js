'use strict';
/** Preloaded into a command: `[sent]` on both outputs at the moment when a request that has the word WORD in it leaves, as it is, in hex or in the address. */
const word = process.env.WORD;
const forms = [word, Buffer.from(word).toString('hex')];
const tell = () => { for (const out of [process.stdout, process.stderr]) out.write('[sent]\n'); };
const { fetch } = globalThis;
globalThis.fetch = (to, o) => {
  if (forms.some((form) => `${to?.url ?? to} ${o?.body ?? ''}`.includes(form))) tell();
  return fetch(to, o);
};
// test/fixtures/write-driver.js has a stand-in for Junction41, and tells this one what goes out.
globalThis.tellSent = (hex) => { if (forms.some((form) => hex.includes(form))) tell(); };
