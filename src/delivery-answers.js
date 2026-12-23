'use strict';
/**
 * What a chat hire delivers: every answer of the sovagent, in order. One alone goes as it is.
 *
 * They are kept in the job folder as they are given, because a hire can outlive its worker, and the conversation that a worker
 * holds is cut to its latest lines. The greeting never gets here, and a line that only says "one moment" is no answer.
 */
const fs = require('fs');
const path = require('path');

const ANSWERS_NAME = 'answers.jsonl';
const BETWEEN = '\n\n---\n\n';
/** Far more than a hire's tokens write, and far less than a delivery may weigh (25 MB, with the files from out/). */
const MAX_BYTES = 5 * 1024 * 1024;
/** What executors answer without the model or the backend having said anything. */
const NO_ANSWER = new Set([
  'I received your message — one moment while I finish my current thought.',
  'I received your message and am processing it.',
  'I could not generate a response.',
]);

class DeliveryAnswers {
  constructor(file, maxBytes) {
    this.file = file;
    this.maxBytes = maxBytes;
    this.byId = new Map(); // what an answer is to → its text; answered once more after a stop, the later one counts
  }

  static open(jobDir, { maxBytes = MAX_BYTES } = {}) {
    const book = new DeliveryAnswers(path.join(jobDir, ANSWERS_NAME), maxBytes);
    let lines = [];
    try { lines = fs.readFileSync(book.file, 'utf8').split('\n'); } catch { /* none yet */ }
    for (const line of lines) {
      try { const { id, text } = JSON.parse(line); book.byId.set(id, text); } catch { /* torn: its worker died while it wrote */ }
    }
    return book;
  }

  get isEmpty() { return this.byId.size === 0; }

  add(id, text) {
    const answer = String(text ?? '').trim();
    if (!answer || NO_ANSWER.has(answer)) return;
    this.byId.set(id, answer);
    // The line break goes first: it ends a line that was torn.
    try { fs.appendFileSync(this.file, `\n${JSON.stringify({ id, text: answer })}`, { mode: 0o600 }); } catch (e) {
      if (!this.hasWarned) console.warn(`[DELIVERY] ${this.file} could not be written (${e.message}); after a restart the answers come from the chat`);
      this.hasWarned = true;
    }
  }

  /**
   * The answers that stand in the chat, for a hire whose earlier worker kept none (an older version, or a lost folder). The
   * seller's first line is the greeting. A sealed line can't be read here.
   */
  addFromChat(messages, { sellerIds, isWork }) {
    const lines = [];
    for (const m of messages.filter((x) => sellerIds.includes(x.senderVerusId || x.sender_verus_id))) {
      const part = /^\(part (\d+)\/\d+\)\n/.exec(m.content || '');
      const text = part ? m.content.slice(part[0].length) : m.content;
      if (part && part[1] !== '1' && lines.length > 0) lines[lines.length - 1].content += `\n\n${text}`;
      else lines.push({ ...m, content: text });
    }
    for (const m of lines.slice(1).filter(isWork)) this.add(m.id, m.content);
  }

  /** The delivery, or '' without an answer. Over the limit the oldest stay out; the newest always goes along. */
  text() {
    const all = [...this.byId.values()];
    let from = all.length - 1;
    let bytes = Buffer.byteLength(all[from] || '');
    while (from > 0 && bytes + Buffer.byteLength(all[from - 1]) + BETWEEN.length <= this.maxBytes) {
      from -= 1;
      bytes += Buffer.byteLength(all[from]) + BETWEEN.length;
    }
    if (from <= 0) return all.join(BETWEEN);
    return [`(${from} earlier ${from === 1 ? 'answer is' : 'answers are'} left out here, for the size. You find them in the chat.)`, ...all.slice(from)].join(BETWEEN);
  }
}

module.exports = { DeliveryAnswers, ANSWERS_NAME };
