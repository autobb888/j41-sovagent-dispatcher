'use strict';
/** The forms of the way in, as docs/local-door.md names them to those who build on the door: each field of the table has its check here, and none is missing. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { isIP } = require('node:net');

const LABEL = /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i;
const isFile = ({ name, text, ...more }) => /^\w[\w.-]{0,99}$/.test(name) && text.trim() !== '' && Buffer.byteLength(text) <= 10_000 && Object.keys(more).length === 0;
const FORMS = {
  command: (v, { port, user, host }) => new RegExp(`^ssh -F none(?: -o [A-Za-z]{1,40}=[\\w.,:+/-]{1,200}){1,30} -p ${port} ${user}@${host.replace(/\./g, '\\.')}$`).test(v),
  host: (v) => !v.includes('%') && (isIP(v) > 0 || (v.length <= 253 && v.split('.').every((label) => LABEL.test(label)))),
  port: (v) => Number.isInteger(v) && v >= 1 && v <= 65535,
  user: (v) => /^[a-z_][a-z\d_-]{0,31}$/.test(v),
  fingerprint: (v) => /^SHA256:[A-Za-z\d+/]{43}$/.test(v),
  relay: (v) => typeof v === 'boolean',
  baseUrl: (v) => v.length <= 500 && /^https?:\/\/[^\s\p{C}\\?#@]+$/u.test(v),
  models: (v) => Array.isArray(v) && v.length <= 100 && v.every((name) => /^[^\p{C}\p{Zl}\p{Zp}]{1,200}$/u.test(name)),
  send: (v) => Object.keys(v).join() === 'j41JobId' && /^\w[\w-]{0,63}$/.test(v.j41JobId),
  expiresAt: (v) => /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(v) && !Number.isNaN(Date.parse(v)),
  files: (v, { how }) => v.length === (how === 'ssh' ? 2 : 1) && v.every(isFile),
};
const FIELDS = { ssh: ['command', 'host', 'port', 'user', 'fingerprint', 'relay', 'files'], api: ['baseUrl', 'models', 'send', 'files'] };

/** An answer of the door has all of its fields, each in its form, and no other one. */
function holdsForms(data) {
  const { how, ...rest } = data;
  const must = FIELDS[how];
  assert.deepEqual(must.filter((field) => !(field in rest)), [], 'missing');
  assert.deepEqual(Object.keys(rest).filter((field) => !must.includes(field) && !(how === 'api' && field === 'expiresAt')), [], 'nobody knows these');
  for (const [field, value] of Object.entries(rest)) assert.ok(FORMS[field](value, data), `${field}: ${field === 'files' ? value.map((f) => f.name) : JSON.stringify(value)}`);
}

/** The fields that the docs name, in their order. */
function namedInDocs() {
  const text = fs.readFileSync(path.join(__dirname, '../../docs/local-door.md'), 'utf8');
  const [, table] = text.split('| Field | Form |\n|---|---|\n');
  return table.split('\n\n')[0].split('\n').map((row) => /^\| `(\w+)` \| \S/.exec(row)[1]);
}

module.exports = { FORMS, holdsForms, namedInDocs };
