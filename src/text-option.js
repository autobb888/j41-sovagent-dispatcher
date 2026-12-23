'use strict';
/**
 * A text for a command, from the command line or from a file. What stands on a command line can be read by every program on this computer
 * for as long as the command runs, and it stays in the shell's history; so each text can come from a file, or from standard input (`-`).
 */
const fs = require('node:fs');

/** Nothing that is said in a hire is longer; the parts of it have their own limits. */
const MAX = 256 * 1024;
const no = (message) => Object.assign(new Error(`TEXT_OPTION: ${message}`), { code: 'TEXT_OPTION' });

/**
 * @param {object} options - of the command
 * @param {string} name - of the option, as in `description` for --description and --description-file
 * @returns {string|undefined} undefined where neither was given
 */
function textOption(options, name) {
  const camel = name.replace(/-(\w)/g, (_, c) => c.toUpperCase());
  const [text, file] = [options[camel], options[`${camel}File`]];
  if (file === undefined) return text;
  if (text !== undefined) throw no(`give --${name} or --${name}-file, not both.`);
  let bytes;
  try {
    if (file !== '-' && fs.statSync(file).size > MAX) throw no(`the text for --${name}-file is longer than 256 KB.`);
    bytes = fs.readFileSync(file === '-' ? 0 : file);
  } catch (e) {
    if (e.code === 'TEXT_OPTION') throw e;
    throw no(`the text for --${name}-file can't be read (${e.code}).`);
  }
  if (bytes.length > MAX) throw no(`the text for --${name}-file is longer than 256 KB.`);
  let read;
  try { read = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { throw no(`the text for --${name}-file isn't text in UTF-8.`); }
  return read.replace(/\r?\n$/, '');
}

module.exports = { textOption };
