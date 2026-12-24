'use strict';
/**
 * The work of a sealed hire on its way from the worker to its dispatcher: a text, and the files from out/. The dispatcher seals them,
 * signs what it sealed, and makes a file of a text that is too long for a message (sealed-hires/worker-way.js).
 */
const path = require('node:path');
const { buildStoredZip, listOutputFiles } = require('./delivery-package');
const { filesFit } = require('./sealed-measure');
const { LIMITS } = require('./sealed-way');

/** The dispatcher may add the text as one more file. */
const ANSWER = { name: 'answer-99.txt', type: 'text/plain', size: LIMITS.text };
const ZIP = 'files.zip';

/** A name without folders, short enough for every disk, and each only once. */
function named(files) {
  const names = new Set();
  return files.map(({ name, data }) => {
    let is = name.replace(/[/\\]/g, '-').replace(/\p{C}/gu, '');
    while (Buffer.byteLength(is) > 200) is = is.slice(1); // its end says what it is
    for (let i = 2, first = is; names.has(is) || !is; i++) is = `${i}-${first || 'file'}`;
    names.add(is);
    return { name: is, data, type: 'application/octet-stream' };
  });
}

/** What is handed in: { text, files }. Files whose list is too long for a message go as one zip, with the names and folders that they have in out/. */
function packed({ content, canary, jobDir }) {
  let files = [];
  let remark = '';
  try { files = listOutputFiles(path.join(jobDir, 'out'), { boundary: jobDir, canary, maxBytes: LIMITS.bytes }); } catch (e) {
    if (e.code !== 'PACKAGE_TOO_LARGE') throw e;
    remark = '\n\n(The files of this work are too large for one delivery: at most 100 MB together. Ask for them.)';
  }
  let list = named(files);
  if (list.length && !filesFit([...list.map(({ name, type, data }) => ({ name, type, size: data.length })), ANSWER])) {
    list = [{ name: ZIP, data: buildStoredZip(files), type: 'application/zip' }];
    remark = `\n\n(The ${files.length} files of this work are packed into ${ZIP}.)`;
  }
  const clean = String(content ?? '').split(canary).join('[redacted]').trim() || 'The work is in the files.'; // where nothing was made at all, nobody comes here (no-work.js)
  if (Buffer.byteLength(clean + remark) <= LIMITS.text) return { text: clean + remark, files: list };
  const name = list.some((f) => f.name === 'answer.txt') ? 'answer-of-the-model.txt' : 'answer.txt';
  return { text: `The work is in the file ${name}: it is too long for a message.${remark}`, files: [...list, { name, data: Buffer.from(clean), type: 'text/plain' }] };
}

/** Resolves when Junction41 has the delivery. Where an earlier worker handed it in already, this only waits for that. */
async function handIn({ agent, content, canary, jobDir }) {
  const { text, files } = agent.hasDelivered ? { text: '', files: [] } : packed({ content, canary, jobDir });
  await agent.deliver({ text, files });
  return { hash: null, uploaded: files.length > 0, tooBig: false, bothSeals: true };
}

module.exports = { handIn, packed };
