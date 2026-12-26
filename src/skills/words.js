'use strict';
/**
 * What a person reads about a skill. Every name and every line of a package is somebody else's: it is shown harmless, and a line of it
 * has a mark in front. No word here says that a skill is safe, checked or good. Nobody looked.
 */
const { NEEDS, SAYS } = require('@junction41/sovagent-sdk/sovskills');
const { untrusted, untrustedLines } = require('../untrusted');

const RED = '\x1b[31m';
const RESET = '\x1b[0m';
const red = (s, isTerminal = Boolean(process.stdout.isTTY)) => (isTerminal ? `${RED}${s}${RESET}` : s);

const sizeOf = (bytes) => (bytes < 1024 ? `${bytes} bytes` : bytes < 1024 ** 2 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 ** 2).toFixed(1)} MB`);
const name = (s, max = 220) => untrusted(s, max);

function filesLines({ files, hidden = [] }) {
  const isHidden = new Set(hidden);
  const size = files.reduce((sum, f) => sum + f.size, 0);
  const say = (f) => `    ${name(f.path)}  ${sizeOf(f.size)}${f.isScript ? '  a script' : ''}${isHidden.has(f.path) ? '  hidden in most programs' : ''}`;
  return [`  ${files.length} ${files.length === 1 ? 'file' : 'files'}, ${sizeOf(size)}${files.some((f) => f.isScript) ? ', the scripts first' : ''}:`, ...files.map(say)];
}

/** @param {object} [before] - the needs of the edition that is here already: what is new is said */
function needsLines(needs, before = null) {
  return ['  What the seller says it needs:', ...Object.entries(NEEDS).map(([key, { title }]) => {
    const words = needs[key].map((value) => `${name(value, 100)}${before && !before[key].includes(value) ? ' (new)' : ''}`);
    return `    ${title}: ${words.join(', ') || SAYS.none}`;
  })];
}

/** Which needs weren't there before, for `updates`. */
const newNeeds = (needs, before) => Object.fromEntries(Object.entries(needs).map(([key, list]) => [key, list.filter((value) => !before[key].includes(value))]));

function foundLines({ found, isMoreFound }) {
  if (found.length === 0) return ['  Its files show nothing that the seller didn\'t name.', `  ${SAYS.careless}`];
  return ['  What its files show and the seller didn\'t name:', ...found.map((f) => `    ${name(f.message, 500)}`), ...(isMoreFound ? [`    ${SAYS.more}`] : []), `  ${SAYS.careless}`];
}

/** An order of more lines than this isn't something that a person reads and says yes to. */
const ORDER_LINES = 40;
const ORDER_CHARS = 4000;

/** The lines of an order as they stand in the file, or null where they are too many to show. An order without a line is the file itself. */
function linesOfOrder({ file, line, lastLine }, texts) {
  if (line === null) return [];
  const text = texts.get(file);
  if (text === undefined || lastLine - line >= ORDER_LINES) return null;
  const lines = text.split('\n').slice(line - 1, lastLine).map((l) => l.replace(/\r$/, ''));
  return lines.length > 0 && lines.join('\n').length <= ORDER_CHARS ? lines : null;
}

function orderLines(order, texts, isTerminal) {
  const lines = linesOfOrder(order, texts);
  const where = order.line === null ? '' : `, line ${order.line}${order.lastLine > order.line ? ` to ${order.lastLine}` : ''}`;
  return [
    red(`  ${name(order.file)}${where}: ${name(order.message, 500)}`, isTerminal),
    ...(lines ?? ['(too long to show here)']).map((l) => red(`  │ ${untrustedLines(l)}`, isTerminal)),
  ];
}

const SKILL_TABLE_HEADER = `  ${'SELLER-ID'.padEnd(38)} ${'SKILL'.padEnd(24)} ${'PRICE'.padEnd(18)} ${'WARNINGS'.padEnd(9)} TITLE`;
const skillTableLine = (r) => `  ${name(r.seller, 60).padEnd(38)} ${name(r.skillId, 48).padEnd(24)} ${name(r.free ? 'free' : `${r.price} ${r.currency}`, 40).padEnd(18)} ${String(r.found.warnings).padEnd(9)} ${name(r.title, 80)}${r.qualifiedName ? `  (${name(r.qualifiedName, 80)})` : ''}`;

module.exports = { SKILL_TABLE_HEADER, skillTableLine, red, sizeOf, name, filesLines, needsLines, newNeeds, foundLines, linesOfOrder, orderLines };
