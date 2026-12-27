'use strict';
/**
 * A QR code for a terminal: bytes, with the least repair (level L), because the link of a phone's request is long and a big code doesn't fit a window.
 * Written by hand so that this program needs no other package for it. test/buying-qr.test.js holds it against codes that another program made.
 */

/** Of each version, 1 to 40: how many bytes of repair a block has, and how many blocks there are (ISO/IEC 18004, table 9, level L). */
const REPAIR = [7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28, 28, 28, 28, 30, 30, 26, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30];
const BLOCKS = [1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8, 8, 9, 9, 10, 12, 12, 12, 13, 14, 15, 16, 17, 18, 19, 19, 20, 21, 22, 24, 25];

const sizeOf = (version) => version * 4 + 17;
/** Where the small squares stand, on both axes. */
function placesOf(version) {
  if (version === 1) return [];
  const count = Math.floor(version / 7) + 2;
  const step = version === 32 ? 26 : Math.ceil((sizeOf(version) - 13) / (count * 2 - 2)) * 2;
  return [6, ...Array.from({ length: count - 1 }, (_, i) => sizeOf(version) - 7 - i * step).reverse()];
}
/** All bytes that a version holds, those for repair too. */
function bytesOf(version) {
  const size = sizeOf(version);
  const small = version === 1 ? 0 : placesOf(version).length;
  const fixed = 3 * 64 + 2 * (size - 16) + 31 + (small ? (small ** 2 - 3) * 25 - (small - 2) * 10 : 0) + (version >= 7 ? 36 : 0);
  return Math.floor((size ** 2 - fixed) / 8);
}
const roomOf = (version) => bytesOf(version) - REPAIR[version - 1] * BLOCKS[version - 1];

/** In the field of 256 numbers that the repair counts in. */
function times(a, b) {
  let is = 0;
  for (let i = 7; i >= 0; i -= 1) is = (is << 1) ^ ((is >>> 7) * 0x11d) ^ (((b >>> i) & 1) * a);
  return is;
}
function divisorOf(length) {
  const is = [...Array(length - 1).fill(0), 1];
  let root = 1;
  for (let i = 0; i < length; i += 1) {
    for (let j = 0; j < length; j += 1) is[j] = times(is[j], root) ^ (is[j + 1] ?? 0);
    root = times(root, 2);
  }
  return is;
}
function repairOf(data, divisor) {
  const rest = Array(divisor.length).fill(0);
  for (const byte of data) {
    const factor = byte ^ rest.shift();
    rest.push(0);
    divisor.forEach((d, i) => { rest[i] ^= times(d, factor); });
  }
  return rest;
}

/** The bytes in the order in which they stand in the code: those of all blocks in turn, then their repair in turn. */
function wordsOf(bytes, version) {
  const long = version > 9;
  const bits = [0, 1, 0, 0, ...bitsOf(bytes.length, long ? 16 : 8), ...bytes.flatMap((b) => bitsOf(b, 8))];
  const room = roomOf(version);
  bits.push(...Array(Math.min(4, room * 8 - bits.length)).fill(0));
  while (bits.length % 8) bits.push(0);
  const data = Array.from({ length: bits.length / 8 }, (_, i) => bits.slice(i * 8, i * 8 + 8).reduce((n, bit) => n * 2 + bit, 0));
  for (let pad = 0xec; data.length < room; pad ^= 0xec ^ 0x11) data.push(pad);
  const count = BLOCKS[version - 1];
  const short = Math.floor(room / count);
  const divisor = divisorOf(REPAIR[version - 1]);
  let at = 0;
  const blocks = Array.from({ length: count }, (_, i) => { const from = at; at += short + (i >= count - (room % count) ? 1 : 0); return data.slice(from, at); });
  const inTurn = (rows) => Array.from({ length: Math.max(...rows.map((r) => r.length)) }, (_, i) => rows.flatMap((r) => (i < r.length ? [r[i]] : []))).flat();
  return [...inTurn(blocks), ...inTurn(blocks.map((b) => repairOf(b, divisor)))];
}
const bitsOf = (n, length) => Array.from({ length }, (_, i) => (n >>> (length - 1 - i)) & 1);

const MASKS = [
  (x, y) => (x + y) % 2 === 0, (x, y) => y % 2 === 0, (x) => x % 3 === 0, (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0, (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0, (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];

/** What a reader has trouble with: long runs, squares of one colour, what looks like a corner, and more dark than light. The mask with the least is taken. */
function troubleOf(rows) {
  const size = rows.length;
  let sum = 0;
  for (const lines of [rows, rows[0].map((_, x) => rows.map((row) => row[x]))]) {
    for (const line of lines) {
      const text = line.map((on) => (on ? '1' : '0')).join('');
      for (const run of text.match(/0{5,}|1{5,}/g) ?? []) sum += run.length - 2;
      sum += 40 * (text.match(/(?=10111010000|00001011101)/g) ?? []).length;
    }
  }
  let dark = 0;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      dark += rows[y][x];
      if (x && y && rows[y][x] === rows[y - 1][x] && rows[y][x] === rows[y][x - 1] && rows[y][x] === rows[y - 1][x - 1]) sum += 3;
    }
  }
  return sum + 10 * Math.floor(Math.abs((dark * 20) / size ** 2 - 10));
}

/** The code as rows of true (dark) and false. Throws where the text is too long for one. */
function modulesOf(text) {
  const bytes = [...Buffer.from(text)];
  const version = Array.from({ length: 40 }, (_, i) => i + 1).find((v) => roomOf(v) >= bytes.length + (v > 9 ? 3 : 2));
  if (!version) throw new Error('This is too long for a QR code');
  const size = sizeOf(version);
  const rows = Array.from({ length: size }, () => Array(size).fill(false));
  const isFixed = Array.from({ length: size }, () => Array(size).fill(false));
  const fix = (x, y, on) => { if (x >= 0 && y >= 0 && x < size && y < size) { rows[y][x] = Boolean(on); isFixed[y][x] = true; } };
  const square = (cx, cy, reach, isDark) => { for (let dy = -reach; dy <= reach; dy += 1) for (let dx = -reach; dx <= reach; dx += 1) fix(cx + dx, cy + dy, isDark(Math.max(Math.abs(dx), Math.abs(dy)))); };

  for (let i = 0; i < size; i += 1) { fix(6, i, i % 2 === 0); fix(i, 6, i % 2 === 0); }
  for (const [x, y] of [[3, 3], [size - 4, 3], [3, size - 4]]) square(x, y, 4, (d) => d !== 2 && d !== 4);
  const places = placesOf(version);
  for (const x of places) for (const y of places) if (!((x === 6 && (y === 6 || y === size - 7)) || (y === 6 && x === size - 7))) square(x, y, 2, (d) => d !== 1);
  if (version >= 7) {
    let rest = version;
    for (let i = 0; i < 12; i += 1) rest = (rest << 1) ^ ((rest >>> 11) * 0x1f25);
    const bits = (version << 12) | rest;
    for (let i = 0; i < 18; i += 1) { const [a, b] = [size - 11 + (i % 3), Math.floor(i / 3)]; fix(a, b, (bits >>> i) & 1); fix(b, a, (bits >>> i) & 1); }
  }
  /** Which mask it has, and level L, twice. */
  const format = (mask) => {
    const data = (1 << 3) | mask;
    let rest = data;
    for (let i = 0; i < 10; i += 1) rest = (rest << 1) ^ ((rest >>> 9) * 0x537);
    const bits = ((data << 10) | rest) ^ 0x5412;
    const bit = (i) => (bits >>> i) & 1;
    for (let i = 0; i <= 5; i += 1) fix(8, i, bit(i));
    fix(8, 7, bit(6)); fix(8, 8, bit(7)); fix(7, 8, bit(8));
    for (let i = 9; i < 15; i += 1) fix(14 - i, 8, bit(i));
    for (let i = 0; i < 8; i += 1) fix(size - 1 - i, 8, bit(i));
    for (let i = 8; i < 15; i += 1) fix(8, size - 15 + i, bit(i));
    fix(8, size - 8, 1);
  };
  format(0); // its place is taken before the data goes in

  const bits = wordsOf(bytes, version).flatMap((b) => bitsOf(b, 8));
  let at = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let i = 0; i < size; i += 1) {
      const y = ((right + 1) & 2) === 0 ? size - 1 - i : i;
      for (const x of [right, right - 1]) if (!isFixed[y][x]) { rows[y][x] = Boolean(bits[at]); at += 1; }
    }
  }

  const data = rows.map((row) => [...row]);
  const masked = MASKS.map((isTurned, mask) => {
    for (let y = 0; y < size; y += 1) for (let x = 0; x < size; x += 1) if (!isFixed[y][x]) rows[y][x] = data[y][x] !== isTurned(x, y);
    format(mask);
    const is = rows.map((row) => [...row]);
    return { is, trouble: troubleOf(is) };
  });
  return masked.reduce((best, one) => (one.trouble < best.trouble ? one : best)).is;
}

/** The light border that a reader needs around it. */
const BORDER = 4;

/** For a terminal: {width, lines}. Two rows to a line, dark on light by colours of its own, whatever the terminal's are. */
function terminalQr(text) {
  const rows = modulesOf(text);
  const width = rows.length + 2 * BORDER;
  const isDark = (x, y) => Boolean(rows[y - BORDER]?.[x - BORDER]);
  const lines = [];
  for (let y = 0; y < width; y += 2) {
    const line = Array.from({ length: width }, (_, x) => [' ', '▄', '▀', '█'][(isDark(x, y) ? 2 : 0) + (isDark(x, y + 1) ? 1 : 0)]).join('');
    lines.push(`\x1b[30;107m${line}\x1b[0m`);
  }
  return { width, lines };
}

module.exports = { modulesOf, terminalQr };
