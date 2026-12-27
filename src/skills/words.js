'use strict';
/**
 * What a person reads about a skill. Every name and every line of a package is somebody else's: it is shown harmless, and a line of it
 * has a mark in front. No word here says that a skill is safe, checked or good. Nobody looked.
 */
const { NEEDS, SAYS } = require('@junction41/sovagent-sdk/sovskills');
const { untrusted, untrustedLines } = require('../untrusted');
const { markOf, NOT_SAID } = require('../warning-mark');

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

const needTitle = (key) => NEEDS[key].title;
/** Which needs weren't there before, for `updates`. */
const newNeeds = (needs, before) => Object.fromEntries(Object.entries(needs).map(([key, list]) => [key, list.filter((value) => !before[key].includes(value))]));

function foundLines({ found, isMoreFound }, isTerminal) {
  if (found.length === 0) return ['  Its files show nothing that the seller didn\'t name.', `  ${SAYS.careless}`];
  return ['  What its files show and the seller didn\'t name:', ...found.map((f) => red(`    ${name(f.message, 500)}`, isTerminal)), ...(isMoreFound ? [`    ${SAYS.more}`] : []), `  ${SAYS.careless}`];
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

/** What Junction41 notes about the seller, with what the seller says to it, or that it didn't say (undefined). */
function warningLines(warning, isTerminal) {
  if (warning === undefined) return [`  ${NOT_SAID}`];
  return (warning ?? []).filter((w) => markOf([w])).flatMap((w) => [red(`  ${markOf([w])}`, isTerminal), ...(w.sellerSays ? [`    The seller says: ${name(w.sellerSays, 500)}`] : [])]);
}

/** What a seller and Junction41 say of a skill, before anybody has it. `needsBefore`: of the edition that is here. */
function pageLines(page, needsBefore = null) {
  const { title, sellerName, seller, edition, licence, format, free, wholePrice, found, warning, bytes } = page;
  return [
    `${name(title, 120)}, edition ${edition.number}, from ${sellerName ? `${name(sellerName, 80)} (${seller})` : seller}`,
    `  ${free ? 'It costs nothing' : `It costs ${name(wholePrice?.amount, 40)} ${name(wholePrice?.currency, 60)}, and the fee`}. ${sizeOf(bytes)}, format ${name(format, 40)}, licence: ${name(licence, 100) || 'none named'}`,
    ...(page.description ? [`  The seller says: ${name(page.description, 1000)}`] : []),
    ...warningLines(warning),
    ...filesLines({ files: page.files }), ...needsLines(page.needs, needsBefore), ...foundByOthers(found),
    `  ${SAYS.notLookedAt}`,
  ];
}
const foundByOthers = ({ nothing, warnings }) => (nothing + warnings === 0 ? ['  Nobody has said yet what they found in it.']
  : [`  Others looked at this very package: ${nothing} found nothing, ${warnings === 0 ? 'and none warns' : `and ${red(`${warnings} ${warnings === 1 ? 'warns' : 'warn'}`)}`}.`]);

/** What others signed about it (results.js). Whoever counts here comes first, by the name that the person gave them. */
function resultLines(is, isTerminal) {
  if (!is.ok) return [red(`  ${is.message}`, isTerminal)];
  const { found: { nothing, warnings }, results } = is;
  if (nothing + warnings === 0) return ['  Nobody has said yet what they found in it.'];
  const say = (r) => {
    const who = r.isTrusted ? `${name(r.name ?? r.signer, 80)}, whose word counts for you` : r.signer;
    const line = `    ${who}: ${r.says} (${r.day})${r.isTrusted && !r.isSigned ? ' Their signature couldn\'t be checked, so this may not be from them.' : ''}`;
    return r.result === 'warning' ? red(line, isTerminal) : line;
  };
  return [`  Others looked at this very package: ${nothing} found nothing, ${warnings} warn. Anybody can say so, so a number of them proves little.`, ...results.slice(0, RESULTS_SHOWN).map(say),
    ...(results.length > RESULTS_SHOWN ? [`    And ${results.length - RESULTS_SHOWN} more: j41-dispatcher skill show`] : [])];
}
const RESULTS_SHOWN = 10;

const SKILL_TABLE_HEADER = `  ${'SELLER-ID'.padEnd(38)} ${'SKILL'.padEnd(24)} ${'PRICE'.padEnd(18)} ${'WARNINGS'.padEnd(9)} TITLE`;
const skillTableLine = (r) => `  ${name(r.seller, 60).padEnd(38)} ${name(r.skillId, 48).padEnd(24)} ${name(r.free ? 'free' : `${r.price} ${r.currency}`, 40).padEnd(18)} ${String(r.found.warnings).padEnd(9)} ${name(r.title, 80)}${r.qualifiedName ? `  (${name(r.qualifiedName, 80)})` : ''}${markOf(r.warning) ? `  ${markOf(r.warning)}` : ''}`;

module.exports = { pageLines, warningLines, resultLines, SKILL_TABLE_HEADER, skillTableLine, red, sizeOf, name, filesLines, needsLines, needTitle, newNeeds, foundLines, linesOfOrder, orderLines };
