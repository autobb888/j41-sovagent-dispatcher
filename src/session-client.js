'use strict';
/**
 * 2B fix wave 2 (C1): the one lazy Junction41 client, for code that outlives a session (contract runtimes, buyer engines,
 * the harness front door). Each use asks for the session again, so a re-login is followed.
 *
 * A member keeps the kind it has on the SDK's J41Client:
 *   - an async method: the call signs in first, then runs;
 *   - an async generator (relayFrames): an async iterable that signs in at its first item, then yields the client's. (It
 *     was wrapped as an async method, so a caller's `for await` got a promise and no contract call reached the relay.)
 *   - a synchronous method (getSessionToken, getBaseUrl, …) cannot wait for a session: calling it throws, and says so;
 *   - anything the SDK client does not have is undefined, so a wrong name fails where it is used.
 * signedIn() gives the signed-in client itself, for a caller that must know the session exists before it goes on (the
 * buyer marks a query sent between the two).
 */

const AsyncGeneratorFunction = Object.getPrototypeOf(async function* generator() { /* its constructor's prototype */ });
const AsyncFunction = Object.getPrototypeOf(async () => {});

/** These give a promise, without being written as an async method. */
const ANSWERS_LATER = new Set(['request']);

/** 'stream' | 'async' | 'sync' | null, as the SDK's client class has it. */
function kindOfMember(name) {
  const { J41Client } = require('@junction41/sovagent-sdk/dist/client/index.js');
  if (name === 'constructor' || !Object.prototype.hasOwnProperty.call(J41Client.prototype, name)) return null;
  const f = J41Client.prototype[name];
  if (typeof f !== 'function') return null;
  const proto = Object.getPrototypeOf(f);
  return proto === AsyncGeneratorFunction ? 'stream' : proto === AsyncFunction || ANSWERS_LATER.has(name) ? 'async' : 'sync';
}

/** @param {() => Promise<object>} session - the signed-in SDK client (cached by the caller; re-login included) */
function sessionClient(session) {
  return new Proxy({}, {
    get(_, name) {
      // Not a thenable: awaiting the client must not call the session.
      if (name === 'then' || typeof name === 'symbol') return undefined;
      if (name === 'signedIn') return async () => session();
      switch (kindOfMember(name)) {
        case 'stream': return async function* stream(...args) { yield* (await session())[name](...args); };
        case 'async': return async (...args) => (await session())[name](...args);
        case 'sync': return () => { throw new Error(`${name} answers at once and the session may not exist yet: use (await client.signedIn()).${name}()`); };
        default: return undefined;
      }
    },
  });
}

module.exports = { sessionClient, kindOfMember };
