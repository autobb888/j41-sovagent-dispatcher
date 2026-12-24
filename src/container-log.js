'use strict';
const { StringDecoder } = require('node:string_decoder');
const { untrusted } = require('./untrusted');

const HEAD = 8; // one byte for the stream, three empty ones, four for the length of what comes
/** Longer than this without a line break is given out in parts. */
const LONGEST = 64 * 1024;

/**
 * The lines of one output, whole whatever the pieces they come in, and harmless: a worker prints what buyers wrote, and its lines go
 * to the dispatcher's window and its log.
 *
 * @param {(line: string) => void} onLine
 * @returns {{ write: (chunk: Buffer) => void, end: () => void }}
 */
function linesFrom(onLine) {
  const decoder = new StringDecoder('utf8');
  let open = ''; // the line so far
  const take = (text) => {
    const lines = (open + text).split('\n');
    open = lines.pop();
    if (open.length >= LONGEST) { lines.push(open); open = ''; }
    for (const line of lines) onLine(untrusted(line.replace(/\r$/, '').replace(/\t/g, '    '), Infinity));
  };
  return {
    write: (chunk) => take(decoder.write(chunk)),
    end() {
      const rest = open + decoder.end();
      open = '';
      if (rest) take(`${rest}\n`);
    },
  };
}

/** The same from the stream of Docker's `logs`, where the pieces of two outputs come in turns: each has its own open line. */
function linesFromDocker(onLine) {
  const outputs = new Map(); // stream number → linesFrom
  let head = Buffer.alloc(0);
  let left = 0;
  let now = null;

  const outputOf = (stream) => {
    if (!outputs.has(stream)) outputs.set(stream, linesFrom(onLine));
    return outputs.get(stream);
  };

  return {
    write(chunk) {
      let at = 0;
      while (at < chunk.length) {
        if (left === 0) {
          const part = chunk.subarray(at, at + HEAD - head.length);
          head = Buffer.concat([head, part]);
          at += part.length;
          if (head.length < HEAD) return;
          now = outputOf(head[0]);
          left = head.readUInt32BE(4);
          head = Buffer.alloc(0);
        } else {
          const part = chunk.subarray(at, at + left);
          at += part.length;
          left -= part.length;
          now.write(part);
        }
      }
    },
    end() {
      for (const output of outputs.values()) output.end();
    },
  };
}

module.exports = { linesFrom, linesFromDocker, LONGEST };
