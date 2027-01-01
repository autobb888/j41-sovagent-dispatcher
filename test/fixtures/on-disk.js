'use strict';
// Preloaded into a program (NODE_OPTIONS=--require). Right before its request to ON_DISK_AT it writes to ON_DISK_REPORT what
// a power cut would take now: {lost: [...], flushed: [...]}, of the files under ~/.j41/dispatcher. A file's content is on the
// disk after an fsync of the file, and its name after an fsync of its folder, as that one's. Locks and half-written files don't count.
const fs = require('node:fs');
const path = require('node:path');

const base = path.join(process.env.HOME, '.j41', 'dispatcher');
const real = { ...fs };
const contents = new Set(); // the inodes that were written to
const names = new Set(); // the paths that were made or replaced
const everything = new Set();
const isOurs = (file) => typeof file === 'string' && path.resolve(file).startsWith(base);
const inode = (file) => real.statSync(file).ino;
const wrote = (file) => { if (isOurs(file)) { contents.add(inode(file)); everything.add(path.resolve(file)); } };
const named = (file) => { if (isOurs(file)) { names.add(path.resolve(file)); everything.add(path.resolve(file)); } };

const paths = new Map(); // of the open files
fs.openSync = function openSync(file, flags, ...more) {
  const isNew = isOurs(file) && !real.existsSync(file);
  const fd = real.openSync(file, flags, ...more);
  if (isOurs(file)) {
    paths.set(fd, path.resolve(file));
    if (isNew) named(file);
    if (/[wa]/.test(String(flags))) contents.add(inode(file));
  }
  return fd;
};
fs.closeSync = function closeSync(fd) { paths.delete(fd); return real.closeSync(fd); };
fs.writeSync = function writeSync(fd, ...more) { if (paths.has(fd)) wrote(paths.get(fd)); return real.writeSync(fd, ...more); };
for (const fn of ['writeFileSync', 'appendFileSync']) {
  fs[fn] = function write(file, ...more) {
    const at = typeof file === 'number' ? paths.get(file) : file;
    const isNew = isOurs(at) && !real.existsSync(at);
    const r = real[fn](file, ...more);
    if (at) wrote(at);
    if (isNew) named(at);
    return r;
  };
}
for (const fn of ['renameSync', 'linkSync']) fs[fn] = function put(from, to) { real[fn](from, to); named(to); };
fs.mkdirSync = function mkdirSync(dir, ...more) {
  const made = [];
  for (let d = path.resolve(dir); isOurs(d) && !real.existsSync(d); d = path.dirname(d)) made.push(d);
  const r = real.mkdirSync(dir, ...more);
  made.forEach(named);
  return r;
};
fs.fsyncSync = function fsyncSync(fd) {
  const r = real.fsyncSync(fd);
  const at = paths.get(fd);
  if (!at) return r;
  if (real.fstatSync(fd).isDirectory()) { for (const name of names) if (path.dirname(name) === at) names.delete(name); } else contents.delete(real.fstatSync(fd).ino);
  return r;
};

const { fetch } = globalThis;
globalThis.fetch = async function fetchAndLook(url, options) {
  if (new URL(url).pathname.endsWith(process.env.ON_DISK_AT)) {
    const there = [...everything].filter((f) => real.existsSync(f) && real.statSync(f).isFile() && !/\.lock|\.tmp/.test(path.basename(f)));
    const hasName = (f) => !names.has(f) && (f === base || hasName(path.dirname(f)));
    const lost = there.filter((f) => !hasName(f) || contents.has(inode(f)));
    const short = (list) => list.map((f) => path.relative(base, f)).sort();
    real.writeFileSync(process.env.ON_DISK_REPORT, JSON.stringify({ lost: short(lost), flushed: short(there.filter((f) => !lost.includes(f))) }));
  }
  return fetch(url, options);
};
