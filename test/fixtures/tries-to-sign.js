'use strict';
// Preloaded into a program (NODE_OPTIONS=--require). As the program ends, it calls each function of the SDK that signs, and our own code, and writes to
// TRIES what each of them said: { name: code }. A function that went to work instead shows as another error, or as 'signed'.
const fs = require('node:fs');
const path = require('node:path');

if (process.env.TRIES) {
  process.on('exit', () => {
    const { SIGNS } = require(path.join(__dirname, '..', '..', 'src', 'signer', 'sdk-closed.js'));
    const tried = (work) => { try { work(); return 'signed'; } catch (e) { return e.code || e.message; } };
    const said = { openLight: tried(() => require(path.join(__dirname, '..', '..', 'src', 'signer', 'light-package.js')).openLight()) };
    for (const [file, names] of Object.entries(SIGNS)) for (const name of names) said[`${file} ${name}`] = tried(() => require(`@junction41/sovagent-sdk/dist/${file}`)[name](process.env.TRIES_WIF, 'a text'));
    fs.writeFileSync(process.env.TRIES, JSON.stringify(said));
  });
}
