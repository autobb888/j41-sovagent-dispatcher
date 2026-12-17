'use strict';
// Preloaded into the program that opens data (openSale's `childFlags`), to hurt it: `--title=<what>:<value>`.
//   full:<bytes>    the person's disk takes this many bytes more
//   memory:<n>      the library has no memory left from the n-th part on that it opens, and says what it says then
//   row:<text>      the memory ends while the row with this text is read
//   die:<call>      it is killed in fs.<call>
//   stuck:<call>    it never comes back from fs.<call>
//   slow:<ms>       it takes this long to give a file its name
//   unnamed:<end>   it is killed before a file whose name ends like this gets it
//   links:<code>    the disk has no links, and says so with this code
//   says:<code>     checkContent finds this one
const fs = require('node:fs');
const Module = require('node:module');

const [what, value] = process.title.split(/:(.*)/s);
const failure = (code, syscall) => Object.assign(new Error(code), { code, syscall });

if (what === 'full') {
  let left = Number(value);
  const { writeFileSync } = fs;
  fs.writeFileSync = (fd, content) => {
    const bytes = Buffer.from(content);
    writeFileSync(fd, bytes.subarray(0, left));
    if (bytes.length > left) throw failure('ENOSPC', 'write');
    left -= bytes.length;
  };
}
if (what === 'memory') {
  const verus = require('@junction41/sovagent-sdk/dist/crypto/seal-v2/verus-lib.js');
  const { sharedVerusLib } = verus;
  let opened = 0;
  verus.sharedVerusLib = async () => {
    const lib = await sharedVerusLib();
    return { ...lib, encryptData: (...a) => lib.encryptData(...a), decryptData: (...a) => {
      opened += 1;
      if (opened >= Number(value)) throw new Error('unreachable');
      return lib.decryptData(...a);
    } };
  };
}
if (what === 'row') {
  const { decode } = TextDecoder.prototype;
  TextDecoder.prototype.decode = function decodeUntil(...a) {
    const text = decode.apply(this, a);
    if (text.includes(value)) throw new RangeError('Invalid string length');
    return text;
  };
}
if (what === 'die') {
  const real = fs[value];
  fs[value] = (...a) => {
    const r = real(...a);
    if (value !== 'writeFileSync' || a[0] > 2) process.kill(process.pid, 'SIGKILL');
    return r;
  };
}
if (what === 'links') fs.linkSync = () => { throw failure(value, 'link'); };
if (what === 'stuck') fs[value] = () => { for (;;); };
if (['unnamed', 'slow'].includes(what)) {
  const { linkSync } = fs;
  fs.linkSync = (from, to) => {
    if (what === 'slow') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(value));
    else if (to.endsWith(value)) process.kill(process.pid, 'SIGKILL');
    linkSync(from, to);
  };
}
if (what === 'says') {
  const { _load } = Module;
  Module._load = function loadOther(name, ...rest) {
    const found = _load.call(this, name, ...rest);
    return name === '@junction41/sovagent-sdk/sovdata' ? { ...found, checkContent: () => ({ ok: false, rows: 0, failures: [{ code: value, detail: 'one that no seller gets to' }] }) } : found;
  };
}
