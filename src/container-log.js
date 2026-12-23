'use strict';
const { StringDecoder } = require('node:string_decoder');

const HEAD = 8; // one byte for the stream, three empty ones, four for the length of what comes
/** Longer than this without a line break is given out in parts. */
const LONGEST = 64 * 1024;

/**
 * The lines of a container's output, from the stream of Docker's `logs`. Each output has its own decoder and its own open line:
 * a character or a line can be cut anywhere, and the other output can come in between.
 *
 * @param {(line: string) => void} onLine
 * @returns {{ write: (chunk: Buffer) => void, end: () => void }}
 */
function linesFromDocker(onLine) {
  const outputs = new Map(); // stream number → { decoder, open: its line so far }
  let head = Buffer.alloc(0);
  let left = 0;
  let now = null;

  const outputOf = (stream) => {
    if (!outputs.has(stream)) outputs.set(stream, { decoder: new StringDecoder('utf8'), open: '' });
    return outputs.get(stream);
  };

  function take(output, text) {
    const lines = (output.open + text).split('\n');
    output.open = lines.pop();
    if (output.open.length >= LONGEST) { lines.push(output.open); output.open = ''; }
    // eslint-disable-next-line no-control-regex
    for (const line of lines) onLine(line.replace(/[\x00-\x08]|\r$/g, ''));
  }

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
          take(now, now.decoder.write(part));
        }
      }
    },
    end() {
      for (const output of outputs.values()) {
        const rest = output.open + output.decoder.end();
        output.open = '';
        if (rest) take(output, `${rest}\n`);
      }
    },
  };
}

module.exports = { linesFromDocker, LONGEST };
